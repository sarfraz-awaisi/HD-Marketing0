import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TOOLS } from "../src/mcp/tools.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// The connector's Auto Shuffle report (get_auto_shuffle_status, used by the
// Claude and n8n connectors) names the receivers and excluded agents. The
// settings save them as { agent_id } (updates 099 and 102), so the report
// must name them from the agents, not read a name the settings do not have.
// All data here is synthetic.
vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });
const admin = "11320000-0000-4000-8000-000000000001",
  ali = "11320000-0000-4000-8000-000000000002",
  sara = "11320000-0000-4000-8000-000000000003",
  gone = "11320000-0000-4000-8000-000000000004",
  unknown = "11320000-0000-4000-8000-0000000000ff";
let pg, db;
beforeAll(async () => {
  ({ pg, db } = await startCrmDatabase());
  await resetPeople(pg, [admin, ali, sara]);
  await pg.query(
    "insert into auth.users(id,email,email_confirmed_at) values($1,'left@gmail.com',now())",
    [gone],
  );
  await pg.query(
    "update profiles set role='agent',name='Left Agent',active=false where id=$1",
    [gone],
  );
}, 90000);
afterAll(async () => {
  await pg?.close();
});
const report = (args = {}) =>
  TOOLS.find((t) => t.name === "get_auto_shuffle_status").run(
    { db, user: { id: admin }, cache: {} },
    args,
  );
const save = (receivers, excluded) =>
  pg.query(
    "insert into crm_private.shuffle_settings(id) values(true) on conflict do nothing;",
  ).then(() =>
    pg.query(
      "update crm_private.shuffle_settings set receivers=$1::jsonb,excluded_agents=$2::jsonb where id",
      [JSON.stringify(receivers), JSON.stringify(excluded)],
    ),
  );

describe("Auto Shuffle report: receivers and excluded agents", () => {
  it("names the agents saved as { agent_id }", async () => {
    await save([{ agent_id: sara }, { agent_id: ali }], [{ agent_id: ali }]);
    const out = await report({ runs: 1 });
    expect(out.data.receivers).toEqual(["Sara Agent", "Ali Agent"]);
    expect(out.data.excluded_agents).toEqual(["Ali Agent"]);
    for (const name of [...out.data.receivers, ...out.data.excluded_agents])
      expect(typeof name).toBe("string");
  });

  it("keeps a disabled agent's name and marks an agent who no longer exists", async () => {
    await save([{ agent_id: ali }, { agent_id: unknown }], [{ agent_id: gone }]);
    const out = await report();
    expect(out.data.receivers).toEqual(["Ali Agent", "Former agent"]);
    expect(out.data.excluded_agents).toEqual(["Left Agent (disabled)"]);
  });

  it("shows empty lists when nobody is chosen", async () => {
    await save([], []);
    const out = await report();
    expect(out.data.receivers).toEqual([]);
    expect(out.data.excluded_agents).toEqual([]);
  });
});
