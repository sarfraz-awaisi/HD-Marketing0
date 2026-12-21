import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activateReceivers,
  resetPeople,
  startCrmDatabase,
} from "./crm-fixture.js";
// Update 110 on a database at 109, as production is before the release: three
// functions get faster and nothing they answer changes. Synthetic data.
const id = (n) => "11000000-0000-4000-8000-00000000000" + n;
const admin = id(1),
  ali = id(2),
  sara = id(3);
const LISTS = [
  {},
  { page: 2 },
  { call: "uncalled" },
  { assignment: "reassigned" },
  { outcome: "Interested" },
  { temperature: "hot" },
  { sort: "added" },
  { view: "pipeline" },
  { view: "pipeline", status: "contacted" },
  { view: "pipeline", focus: "pipeline" },
];
const sql = () =>
  readFile(
    new URL(
      "../../supabase/migrations/110_faster_lead_lists_and_shuffle.sql",
      import.meta.url,
    ),
    "utf8",
  );
let t, before, after;
const functions = async () =>
  (
    await t.one(
      "select jsonb_object_agg(p.oid::regprocedure::text,md5(pg_get_functiondef(p.oid))) s from pg_proc p where p.pronamespace='public'::regnamespace and p.prokind='f'",
    )
  ).s;
// Everything the functions answer, for both agents and the administrator.
async function answers() {
  const lists = [];
  for (const agent of [ali, sara])
    for (const q of LISTS)
      lists.push(
        (await t.one("select agent_lead_list($1,$2) v", [agent, q])).v,
      );
  const plan = (await t.one("select shuffle_preview($1,1,1,50,1,1) v", [admin]))
    .v;
  delete plan.generated_at;
  return {
    lists,
    plan,
    histories: await t.all(
      "select lead_no,lead_workspace(id) v from leads order by lead_no",
    ),
  };
}

beforeAll(async () => {
  t = await startCrmDatabase({ before: "110" });
  await resetPeople(t.pg, [admin, ali, sara]);
  await activateReceivers(t.pg, admin);
  await t.pg.exec(
    "insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;" +
      "update crm_private.shuffle_settings set mode='shadow',receivers='[]',excluded_agents='[]',daily_cap=100,never_worked_days=1 where id;" +
      "update crm_settings set work_days='{1,2,3,4,5,6,7}' where id",
  );
  // 48 leads: half with Ali, half moved from Sara to Ali or back, with calls,
  // follow-ups and visits before and after the move.
  for (let n = 0; n < 48; n++) {
    const { id: lead } = await t.one(
      "select (create_lead(jsonb_build_object('name',$1::text),$2,$3,'fixture')).id",
      ["Lead " + n, "+92315" + String(n).padStart(7, "0"), admin],
    );
    const owners = n % 2 ? [n % 4 === 1 ? sara : ali] : [];
    owners.push(n % 3 ? ali : sara);
    for (const agent of owners.filter((a, i) => a !== owners[i - 1]))
      await t.pg.query("select assign_lead($1,$2,$3,'t')", [
        lead,
        admin,
        agent,
      ]);
  }
  await t.pg.exec(`set session_replication_role=replica;
    with o as (select a.id,a.lead_id,row_number() over(partition by a.lead_id order by a.created_at desc,a.id) n from assignments a)
    update assignments a set created_at=now()-make_interval(days=>5*o.n::int) from o where o.id=a.id;
    update leads l set assigned_at=(select max(a.created_at) from assignments a where a.lead_id=l.id and a.agent_id=l.assigned_agent);
    insert into calls(lead_id,agent_id,status,outcome,started_at,created_at,ended_at,deal_tags)
     select l.id,l.assigned_agent,case when l.lead_no%5=0 then 'failed' else 'completed' end,
      (array['No answer','Interested','Follow-up required','Not interested','Interested'])[1+l.lead_no%5],x.ts,x.ts,x.ts,
      case when l.lead_no%5=1 then array['Hot lead'] else '{}' end
     from leads l cross join lateral (select l.assigned_at+make_interval(hours=>h) as ts from unnest(array[-30,2]) h) x where l.lead_no%4>0;
    insert into audit_log(actor_id,action,entity,entity_id) select agent_id,'call.manual_logged','calls',id::text from calls;
    insert into followups(lead_id,agent_id,due_at,status,created_at)
     select id,assigned_agent,now()+make_interval(days=>(lead_no%7)::int-3),'pending',assigned_at+interval '2 hours' from leads where lead_no%3=0;
    insert into visits(lead_id,property_id,agent_id,scheduled_at,status,created_at,updated_at)
     select id,gen_random_uuid(),assigned_agent,now()+make_interval(days=>(lead_no%9)::int-4),'scheduled',assigned_at+interval '2 hours',now() from leads where lead_no%6=1;
    set session_replication_role=origin;`);
  before = { functions: await functions(), answers: await answers() };
  await t.pg.exec(await sql());
  after = { functions: await functions(), answers: await answers() };
}, 240000);
afterAll(async () => {
  await t?.pg.close();
});

describe("update 110 on a database at 109", () => {
  it("edits three functions; a second run changes nothing", async () => {
    expect(
      Object.keys(after.functions)
        .filter((k) => after.functions[k] !== before.functions[k])
        .sort(),
    ).toEqual([
      "agent_lead_list(uuid,jsonb)",
      "lead_workspace(uuid)",
      "shuffle_preview(uuid,integer,integer,integer,integer,integer)",
    ]);
    await t.pg.exec(await sql());
    expect(await functions()).toEqual(after.functions);
  });

  it("answers exactly what they answered before", () => {
    expect(after.answers).toEqual(before.answers);
    // The comparison covers something: leads on the lists, moved leads,
    // planned moves, commitments and leads for review.
    const { lists, plan, histories } = after.answers;
    expect(lists.filter((l) => l.data.length).length).toBeGreaterThan(12);
    expect(histories.filter((h) => h.v.reassigned).length).toBeGreaterThan(5);
    expect(plan.totals.would_move).toBeGreaterThan(0);
    expect(plan.totals.commitments).toBeGreaterThan(0);
    expect(plan.totals.for_review).toBeGreaterThan(0);
  });

  it("works out each lead's history once per list, not once per use", async () => {
    const { n } = await t.one(
      "select count(*)::int n from leads where assigned_agent=$1",
      [ali],
    );
    await t.pg.exec("set track_functions='all'");
    const calls = await t.pg.transaction(async (tx) => {
      await tx.query("select agent_lead_list($1,'{}')", [ali]);
      return (
        await tx.query(
          "select funcname,calls::int from pg_stat_xact_user_functions where funcname in ('lead_workspace','workspace_since')",
        )
      ).rows;
    });
    expect(n).toBeGreaterThan(20);
    expect(Object.fromEntries(calls.map((c) => [c.funcname, c.calls]))).toEqual(
      { lead_workspace: n, workspace_since: n },
    );
  });
});
