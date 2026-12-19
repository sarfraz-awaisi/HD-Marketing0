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
// Update 108 on a database at 107, as production is before the release: no
// row changes and only three functions are edited. Then its two rules: the
// lead lists by Pakistan day, and no Auto Shuffle to an agent who already
// had 3 answered calls on the lead. Synthetic data only.
const admin = "10800000-0000-4000-8000-000000000001",
  ali = "10800000-0000-4000-8000-000000000002",
  sara = "10800000-0000-4000-8000-000000000003";
const sql = () =>
  readFile(
    new URL(
      "../../supabase/migrations/108_lead_dates_and_shuffle_worked.sql",
      import.meta.url,
    ),
    "utf8",
  );
let t,
  before,
  after,
  early,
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
const quietly = async (run) => {
  await t.pg.exec("set session_replication_role=replica");
  try {
    await run();
  } finally {
    await t.pg.exec("set session_replication_role=origin");
  }
};
async function lead(name, agent) {
  const { id } = await t.one(
    "select (create_lead(jsonb_build_object('name',$1::text),$2,$3,'fixture')).id",
    [name, "+92313" + String(phone++).padStart(7, "0"), admin],
  );
  if (agent)
    await t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [
      [id],
      admin,
      agent,
    ]);
  return id;
}

beforeAll(async () => {
  t = await startCrmDatabase({ before: "108" });
  await resetPeople(t.pg, [admin, ali, sara]);
  await lead("Existing customer", ali);
  // The app deployed before the database update says what is missing.
  early = [
    await api("get", "/leads/all?from=2026-12-11"),
    await api("get", "/my-leads?to=2026-12-11", ali),
    await api("get", "/leads/all"),
  ].map((r) => [r.status, r.body.error]);
  before = await snapshot();
  await t.pg.exec(await sql());
  after = await snapshot();
}, 240000);
afterAll(async () => {
  await t?.pg.close();
});
beforeEach(() => resetPeople(t.pg, [admin, ali, sara]));

describe("update 108 on a database at 107", () => {
  it("edits three functions and no row; a second run changes nothing", async () => {
    expect(after.rows).toEqual(before.rows);
    const changed = Object.keys(after.functions).filter(
      (k) => after.functions[k] !== before.functions[k],
    );
    expect(changed.sort()).toEqual([
      "admin_lead_list(uuid,jsonb)",
      "agent_lead_list(uuid,jsonb)",
      "shuffle_preview(uuid,integer,integer,integer,integer,integer)",
    ]);
    expect(Object.keys(after.functions)).toEqual(Object.keys(before.functions));
    await t.pg.exec(await sql());
    expect((await snapshot()).functions).toEqual(after.functions);
  });
  it("before it, only the date filter waits for the update", () => {
    const needs = "The date filter needs CRM database update 108 after 107.";
    expect(early).toEqual([
      [503, needs],
      [503, needs],
      [200, undefined],
    ]);
  });
});

describe("leads by day, in Pakistan time", () => {
  // Added, and assigned to Ali, at these moments (Pakistan is UTC+5).
  const moments = [
    ["Last second of the 10th", "2026-12-10T18:59:59Z", "2026-12-14T06:00:00Z"],
    [
      "First second of the 11th",
      "2026-12-10T19:00:00Z",
      "2026-12-10T19:00:00Z",
    ],
    ["Last second of the 11th", "2026-12-11T18:59:59Z", "2026-12-11T18:59:59Z"],
    [
      "First second of the 12th",
      "2026-12-11T19:00:00Z",
      "2026-12-11T19:00:00Z",
    ],
    ["The 13th", "2026-12-13T06:00:00Z", "2026-12-13T06:00:00Z"],
  ];
  const ids = {};
  beforeEach(async () => {
    for (const [name, added, assigned] of moments) {
      ids[name] = await lead(name, ali);
      await quietly(() =>
        t.pg.query(
          "update leads set created_at=$2,assigned_at=$3 where id=$1",
          [ids[name], added, assigned],
        ),
      );
    }
  });
  const names = async (path, user) => {
    const { body } = await api("get", path, user).expect(200);
    expect(body.count).toBe(body.data.length);
    return body.data.map((r) => r.name).sort();
  };

  it("administrators see the leads added on one day, on several, or from a day on, with the other filters and Select all", async () => {
    expect(await names("/leads/all?from=2026-12-11&to=2026-12-11")).toEqual([
      "First second of the 11th",
      "Last second of the 11th",
    ]);
    expect(await names("/leads/all?from=2026-12-10&to=2026-12-12")).toEqual([
      "First second of the 11th",
      "First second of the 12th",
      "Last second of the 10th",
      "Last second of the 11th",
    ]);
    expect(await names("/leads/all?from=2026-12-12")).toEqual([
      "First second of the 12th",
      "The 13th",
    ]);
    expect(await names("/leads/all?to=2026-12-10")).toEqual([
      "Last second of the 10th",
    ]);
    expect(
      await names("/leads/all?from=2026-12-11&to=2026-12-11&search=Last"),
    ).toEqual(["Last second of the 11th"]);
    const { body } = await api(
      "get",
      "/leads/all/selection?from=2026-12-11&to=2026-12-11",
    ).expect(200);
    expect(body.ids.sort()).toEqual(
      [ids["First second of the 11th"], ids["Last second of the 11th"]].sort(),
    );
  });

  it("agents see the leads assigned to them on those days, whenever they were added", async () => {
    expect(await names("/my-leads?from=2026-12-11&to=2026-12-11", ali)).toEqual(
      ["First second of the 11th", "Last second of the 11th"],
    );
    expect(await names("/my-leads?from=2026-12-14&to=2026-12-14", ali)).toEqual(
      ["Last second of the 10th"],
    );
    expect(
      await names("/my-leads?from=2026-12-01&to=2026-12-31", sara),
    ).toEqual([]);
  });

  it("an old lead with no assignment time saved counts on the day of its last assignment to the agent", async () => {
    await quietly(async () => {
      await t.pg.query("update leads set assigned_at=null where id=$1", [
        ids["The 13th"],
      ]);
      await t.pg.query(
        "update assignments set created_at='2026-12-15T06:00:00Z' where lead_id=$1",
        [ids["The 13th"]],
      );
    });
    expect(await names("/my-leads?from=2026-12-15&to=2026-12-15", ali)).toEqual(
      ["The 13th"],
    );
  });

  it("refuses dates that are not days, days in the wrong order, and dates on the Lead pipeline", async () => {
    for (const q of [
      "from=2026-02-31",
      "from=yesterday",
      "from=0001-01-01",
      "to=2026-12-11T00:00",
      "from=2026-12-12&to=2026-12-11",
    ]) {
      await api("get", "/leads/all?" + q).expect(400);
      await api("get", "/my-leads?" + q, ali).expect(400);
    }
    for (const [fn, actor] of [
      ["admin_lead_list", admin],
      ["agent_lead_list", ali],
    ])
      for (const q of [
        { from: "infinity" },
        { from: "2026-12-12", to: "2026-12-11" },
        { to: "2026-02-31" },
      ])
        expect(
          (await t.db.rpc(fn, { p_actor: actor, p_query: q })).error,
        ).toMatchObject({ message: "Choose valid lead filters" });
    expect(
      (
        await t.db.rpc("agent_lead_list", {
          p_actor: ali,
          p_query: { view: "pipeline", from: "2026-12-11" },
        })
      ).error,
    ).toMatchObject({ message: "Choose valid lead filters" });
  });
});

describe("Auto Shuffle and an agent who already worked the lead 3 times", () => {
  const unanswered = ["No answer", "Busy", "Wrong number", "Number off"];
  // Sara had the lead first and saved these outcomes; it is now Ali's, and
  // he has not called for 5 days. Sara is the only other agent.
  async function shuffled(outcomes) {
    const id = await lead("Customer", sara);
    for (const outcome of outcomes)
      await t.pg.query("select log_manual_call($1,$2,$3::jsonb,'t')", [
        id,
        sara,
        JSON.stringify({
          answered: !unanswered.includes(outcome),
          started_at: new Date(Date.now() - 60000).toISOString(),
          duration_seconds: unanswered.includes(outcome) ? 0 : 60,
          outcome,
          notes: "",
          deal_tags: [],
        }),
      ]);
    await t.pg.query("update leads set assigned_agent=$2 where id=$1", [
      id,
      ali,
    ]);
    const s = "make_interval(days=>5)";
    await quietly(async () => {
      await t.pg.query(
        `update leads set assigned_at=now()-${s},created_at=created_at-${s} where id=$1`,
        [id],
      );
      await t.pg.query(
        `update assignments set created_at=created_at-${s} where lead_id=$1`,
        [id],
      );
      await t.pg.query(
        `update calls set started_at=started_at-${s},ended_at=ended_at-${s},created_at=created_at-${s},outcome_submitted_at=outcome_submitted_at-${s} where lead_id=$1`,
        [id],
      );
    });
    return id;
  }
  const preview = async () =>
    (await api("get", "/auto-shuffle/preview?page_size=50").expect(200)).body;
  beforeEach(async () => {
    await t.pg.exec(
      "delete from crm_private.shuffle_moves where true;delete from crm_private.shuffle_runs where true;" +
        "delete from crm_private.shuffle_keeps where true;" +
        "update crm_settings set work_days='{1,2,3,4,5,6,7}',work_end='23:59',first_call_grace_minutes=1 where id;delete from attendance_holidays where true;" +
        "update crm_private.shuffle_settings set mode='shadow',never_worked_days=3,interested_days=5,missed_followup_days=6," +
        "low_priority_days=2,low_priority_outcomes=array['Busy','Number off','No answer'],allow_previous_agents=true,daily_cap=20," +
        "receivers='[]',excluded_agents='[]',run_days='{1,2,3,4,5,6,7}',run_at='10:00',agent_daily_shuffle_cap=10," +
        "total_daily_shuffle_cap=30,protected_inactive_days=15 where id",
    );
    await activateReceivers(t.pg, admin);
  });

  it("3 answered calls: never again, listed for review with the reason", async () => {
    const id = await shuffled([
      "Not interested",
      "Interested",
      "Follow-up required",
    ]);
    const p = await preview();
    expect(p.totals.would_move).toBe(0);
    expect(p.totals.review).toEqual({ no_safe_receiver: 1 });
    expect(p.for_review).toMatchObject([
      { lead_id: id, reason: "no_safe_receiver", detail: ["worked_3_times"] },
    ]);
    // Live: the run leaves it too.
    await t.pg.query(
      "update crm_private.shuffle_settings set mode='live' where id",
    );
    expect(
      (await api("post", "/auto-shuffle/run").expect(200)).body,
    ).toMatchObject({ moved: 0 });
    expect(
      (await t.one("select assigned_agent a from leads where id=$1", [id])).a,
    ).toBe(ali);
  });

  it("2 answered calls and any number without an answer: still receives it", async () => {
    const id = await shuffled([
      "Not interested",
      "Interested",
      "No answer",
      "Busy",
      "Number off",
      "Wrong number",
      "No answer",
    ]);
    const p = await preview();
    expect(p.totals.would_move).toBe(1);
    await t.pg.query(
      "update crm_private.shuffle_settings set mode='live' where id",
    );
    await api("post", "/auto-shuffle/run").expect(200);
    expect(
      (await t.one("select assigned_agent a from leads where id=$1", [id])).a,
    ).toBe(sara);
  });

  it("never worked by the agent: receives it", async () => {
    await shuffled([]);
    expect((await preview()).totals.would_move).toBe(1);
  });

  it("goes to another chosen agent when there is one", async () => {
    const omar = "10800000-0000-4000-8000-000000000004";
    await t.pg.query(
      "insert into auth.users(id,email,email_confirmed_at) values($1,'omar@gmail.com',now())",
      [omar],
    );
    await t.pg.query(
      "update profiles set active=true,role='agent',name='Omar Agent' where id=$1",
      [omar],
    );
    await shuffled(["Not interested", "Interested", "Interested"]);
    const p = await preview();
    expect(p.would_move).toMatchObject([{ to: { id: omar } }]);
  });
});
