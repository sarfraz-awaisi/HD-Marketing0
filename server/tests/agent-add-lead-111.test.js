import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 111: an agent adds a lead from All my leads. It is theirs from the
// start, like a lead an administrator gives them, without a notification to
// themselves; a number already in the CRM is refused without the customer's
// name.
const admin = "11100000-0000-4000-8000-000000000001",
  ali = "11100000-0000-4000-8000-000000000002",
  sara = "11100000-0000-4000-8000-000000000003";
let pg, db, one, all;
beforeAll(async () => {
  ({ pg, db, one, all } = await startCrmDatabase());
}, 60000);
afterAll(async () => {
  await pg?.close();
});
beforeEach(async () => {
  await resetPeople(pg, [admin, ali, sara]);
});
const app = () => createApp(trustedMfaFixture(db));
const as = (user) => ({ Authorization: "Bearer " + user });
const add = (server, user, body) =>
  request(server).post("/api/my-leads").set(as(user)).send(body);
const customer = (phone = "03001112233", extra = {}) => ({
  name: "Walk-in customer",
  phone,
  ...extra,
});

describe("agents add leads (update 111)", () => {
  it("gives the new lead to the agent who added it, with the usual deadline and history", async () => {
    const server = app();
    const res = await add(
      server,
      ali,
      customer("0300 111 2233", {
        email: "buyer@example.com",
        source: "WhatsApp",
        budget_min: 5000000,
        budget_max: 9000000,
        preferred_location: "Bahria Town",
      }),
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      name: "Walk-in customer",
      assigned_agent: ali,
      source: "WhatsApp",
      status: "new",
      masked_phone: "+92******233",
      preferred_location: "Bahria Town",
    });
    expect(res.body.lead_no).toBeGreaterThan(0);
    const lead = await one(
      "select l.assigned_at,l.call_due_at,l.first_call_at,p.phone from leads l join crm_private.lead_phones p on p.lead_id=l.id where l.id=$1",
      [res.body.id],
    );
    expect(lead.phone).toBe("+923001112233");
    expect(lead.assigned_at).not.toBeNull();
    expect(lead.call_due_at).not.toBeNull();
    expect(lead.first_call_at).toBeNull();
    expect(
      await all("select agent_id,actor_id from assignments where lead_id=$1", [
        res.body.id,
      ]),
    ).toEqual([{ agent_id: ali, actor_id: ali }]);
    expect(
      await all(
        "select actor_id,action,metadata from audit_log where entity='leads' and entity_id=$1 order by action",
        [res.body.id],
      ),
    ).toEqual([
      { actor_id: ali, action: "assign", metadata: { agent_id: ali } },
      { actor_id: ali, action: "create", metadata: { added_by: "agent" } },
    ]);
    // No "New lead assigned" notification for a lead they added themselves.
    expect(await all("select type from notifications")).toEqual([]);
    // A lead an administrator gives still notifies the agent, as before.
    const given = await request(server)
      .post("/api/leads")
      .set(as(admin))
      .send({ ...customer("03004445566"), assigned_agent: ali });
    expect(given.status).toBe(201);
    expect(await all("select user_id,type,lead_id from notifications")).toEqual(
      [{ user_id: ali, type: "lead_assigned", lead_id: given.body.id }],
    );
    // It is in All my leads at once, and only there.
    const mine = await request(server).get("/api/my-leads").set(as(ali));
    expect(mine.status).toBe(200);
    expect(mine.body.data.map((row) => row.id).sort()).toEqual(
      [res.body.id, given.body.id].sort(),
    );
    const saras = await request(server).get("/api/my-leads").set(as(sara));
    expect(saras.body.data).toEqual([]);
  });

  it("refuses a number already in the CRM, without the customer's name", async () => {
    const server = app();
    const first = await add(server, ali, customer());
    expect(first.status).toBe(201);
    const no = "HD-" + String(first.body.lead_no).padStart(6, "0");
    const again = await add(server, ali, customer("+92 300 1112233"));
    expect(again.status).toBe(409);
    expect(again.body.error).toBe(`This number is already your lead ${no}.`);
    const other = await add(server, sara, {
      name: "Someone else",
      phone: "00923001112233",
    });
    expect(other.status).toBe(409);
    expect(other.body.error).toBe(
      `This number is already in the CRM as ${no}. Ask an administrator.`,
    );
    expect(JSON.stringify(other.body)).not.toContain("Walk-in");
    await pg.query(
      "update leads set deleted_at=now(),deleted_by=$1,delete_reason='Test removal',deleted_batch=gen_random_uuid() where id=$2",
      [admin, first.body.id],
    );
    const deleted = await add(server, sara, customer());
    expect(deleted.status).toBe(409);
    expect(deleted.body.error).toBe(
      `This number is in Deleted leads (${no}). Ask an administrator to restore it.`,
    );
    expect(await one("select count(*)::int n from leads")).toEqual({ n: 1 });
  });

  it("is only for active agents, who cannot choose another agent or an import source", async () => {
    const server = app();
    const byAdmin = await add(server, admin, customer());
    expect(byAdmin.status).toBe(403);
    // Administrators keep their own Add lead; agents cannot use it.
    const adminRoute = await request(server)
      .post("/api/leads")
      .set(as(ali))
      .send(customer());
    expect(adminRoute.status).toBe(403);
    for (const body of [
      customer("03001112233", { assigned_agent: sara }),
      customer("03001112233", { source: "CSV" }),
      customer("03001112233", { source: "Meta" }),
      customer("03001112233", { ad_name: "DHA plots" }),
      customer("03001112233", { budget_min: 900, budget_max: 100 }),
      customer("12"),
      customer("03001112233", { name: "   " }),
      { phone: "03001112233" },
    ])
      expect((await add(server, ali, body)).status).toBe(400);
    expect(await one("select count(*)::int n from leads")).toEqual({ n: 0 });
    // The database refuses anyone but an active agent too.
    for (const actor of [admin, sara]) {
      if (actor === sara)
        await pg.query("update profiles set active=false where id=$1", [sara]);
      await expect(
        pg.query("select public.agent_create_lead($1,$2,$3,'test')", [
          { name: "Direct call" },
          "03009998877",
          actor,
        ]),
      ).rejects.toThrow("Agent access required");
    }
    await expect(
      pg.query("select public.agent_create_lead($1,$2,$3,'test')", [
        { name: "Direct call", source: "CSV" },
        "03009998877",
        ali,
      ]),
    ).rejects.toThrow("Choose the source");
    expect(await one("select count(*)::int n from leads")).toEqual({ n: 0 });
  });

  it("can be called only by the server", async () => {
    expect(
      await all(
        "select r.rolname from pg_roles r where r.rolname in ('anon','authenticated','service_role') and has_function_privilege(r.rolname,'public.agent_create_lead(jsonb,text,uuid,text)','execute') order by 1",
      ),
    ).toEqual([{ rolname: "service_role" }]);
  });
});
