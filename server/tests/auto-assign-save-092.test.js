import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 092: Supabase runs every API call with pg-safeupdate, which refuses
// an UPDATE or DELETE without a WHERE clause, even inside a function, so
// update 091's Save failed in production. The test database has no
// safeupdate, so this reads the functions' own text: no automatic
// assignment function may update or delete without WHERE.
const admin = "92000000-0000-4000-8000-000000000001",
  abru = "92000000-0000-4000-8000-000000000002",
  shiza = "92000000-0000-4000-8000-000000000003";
const migration = new URL(
  "../../supabase/migrations/092_auto_assign_save_fix.sql",
  import.meta.url,
);
const checkFile = new URL(
  "../../supabase/check-auto-assign-save-092.sql",
  import.meta.url,
);
// UPDATE … SET or DELETE FROM with no WHERE before the statement ends
// (comments left out; INSERT … ON CONFLICT DO UPDATE is not one).
export function unguarded(body) {
  return body
    .replace(/--[^\n]*/g, "")
    .split(";")
    .filter(
      (s) =>
        !/on\s+conflict/i.test(s) &&
        /\b(delete\s+from\s+[\w."]+|update\s+[\w."]+(\s+\w+)?\s+set)\b/i.test(
          s,
        ) &&
        !/\bwhere\b/i.test(s),
    )
    .map((s) => s.replace(/\s+/g, " ").trim());
}
const functions = async (t) =>
  t.all(
    "select p.proname,pg_get_functiondef(p.oid) body from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname like 'auto_assign%' order by 1",
  );
const problems = async (t) =>
  (await functions(t)).flatMap((f) =>
    unguarded(f.body).map((s) => `${f.proname}: ${s}`),
  );

describe("update 092: Save works under pg-safeupdate", () => {
  let t;
  beforeAll(async () => {
    t = await startCrmDatabase({ before: "092" });
    await resetPeople(t.pg, [admin, abru, shiza]);
    await t.pg.query(
      "insert into crm_private.auto_assign_settings(id) values(true) on conflict do nothing",
    );
  }, 120000);
  afterAll(async () => {
    await t?.pg.close();
  });
  const check = async () => t.one(await readFile(checkFile, "utf8"));

  it("finds 091's DELETE without WHERE, fixes only that, reruns as a no-op and refuses before 091", async () => {
    expect(await problems(t)).toEqual([
      "auto_assign_save: delete from crm_private.auto_assign_rules",
    ]);
    expect(await check()).toMatchObject({
      release_stage: "at 091, ready for 092",
      transactions_open_over_1_min: 0,
    });
    const before = await functions(t);
    const sql = await readFile(migration, "utf8");
    await t.pg.exec(sql);
    expect(await check()).toMatchObject({ release_stage: "at 092" });
    expect(await problems(t)).toEqual([]);
    // Only auto_assign_save changed; a rerun changes nothing.
    const after = await functions(t);
    expect(
      after.filter((f, i) => f.body !== before[i].body).map((f) => f.proname),
    ).toEqual(["auto_assign_save"]);
    await t.pg.exec(sql);
    expect(await functions(t)).toEqual(after);
    // Saving still replaces the agents and their percentages.
    const app = createApp(trustedMfaFixture(t.db));
    const save = (version, agents) =>
      request(app)
        .put("/api/leads/auto-assign")
        .set({ Authorization: "Bearer " + admin })
        .send({ version, state: "off", batch_size: 20, scope: "new", agents })
        .expect(200);
    await save(0, [
      { agent_id: abru, percent: 40 },
      { agent_id: shiza, percent: 60 },
    ]);
    const saved = await save(1, [{ agent_id: shiza, percent: 100 }]);
    expect(
      saved.body.rules.map((r) => [r.agent_id, Number(r.percent)]),
    ).toEqual([[shiza, 100]]);
    const at090 = await startCrmDatabase({ before: "091" });
    try {
      await expect(at090.pg.exec(sql)).rejects.toThrow(
        "Apply CRM updates up to 091 before update 092.",
      );
    } finally {
      await at090.pg.close();
    }
  }, 180000);
});
