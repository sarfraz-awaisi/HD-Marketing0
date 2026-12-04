import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Updates 094 and 095: All my leads filters by temperature; the protected
// Lead pipeline (evidence, no quantity limit, monitoring, reviews), Do Not
// Contact and follow-up history. Synthetic data only.
const admin = "95000000-0000-4000-8000-000000000001",
  ali = "95000000-0000-4000-8000-000000000002",
  sara = "95000000-0000-4000-8000-000000000003";
let t,
  phone = 0,
  property;
const app = () => createApp(trustedMfaFixture(t.db));
const as = (user) => ({ Authorization: "Bearer " + user });
const api = (method, path, user = ali) =>
  request(app())
    [method]("/api" + path)
    .set(as(user));
const nextPhone = () => "+92307" + String(phone++).padStart(7, "0");
async function lead(name, agent, number = nextPhone()) {
  const { id } = await t.one(
    "select (create_lead(jsonb_build_object('name',$1::text),$2,$3,'fixture')).id",
    [name, number, admin],
  );
  if (agent) await assign([id], agent);
  return id;
}
const assign = (ids, agent) =>
  t.pg.query("select admin_assign_leads($1,$2,$3,'t')", [ids, admin, agent]);
const unanswered = ["No answer", "Busy", "Wrong number", "Number off"];
// A call logged through the API, as the call dialog logs it. A follow-up
// time schedules the follow-up as the server does after the call (the test
// database adapter has no .limit(), so it is posted here).
function call(id, outcome, options) {
  const done = logCall(id, outcome, options);
  // As with supertest: call(...).expect(201).
  return Object.assign(done, {
    expect: (status) =>
      done.then((res) => {
        expect(res.status).toBe(status);
        return res;
      }),
  });
}
async function logCall(
  id,
  outcome,
  { by = ali, notes = "", tags = [], followUp } = {},
) {
  const res = await api("post", `/leads/${id}/calls/manual`, by).send({
    answered: !unanswered.includes(outcome),
    started_at: new Date(Date.now() - 5 * 60000).toISOString(),
    duration_seconds: unanswered.includes(outcome) ? 0 : 95,
    outcome,
    notes,
    deal_tags: tags,
    ...(followUp && { follow_up_at: followUp }),
  });
  if (followUp && res.status === 201 && !res.body.followup)
    await api("post", "/followups", by)
      .send({
        lead_id: id,
        due_at: followUp,
        status: "pending",
        notes: [`Call outcome: ${outcome}`, notes].filter(Boolean).join(" · "),
      })
      .expect(201);
  return res;
}
const inDays = (days) => new Date(Date.now() + days * 86400000).toISOString();
const protect = (id, by = ali, body = {}) =>
  api("post", `/leads/${id}/protect`, by).send(body);
// Moves a lead's assignment, calls, follow-ups and protection back in time
// (triggers off, so nothing is recorded as a change).
async function age(id, days) {
  const shift = `make_interval(days=>${Number(days)})`;
  await t.pg.exec("set session_replication_role=replica");
  try {
    await t.pg.query(
      `update leads set assigned_at=assigned_at-${shift} where id=$1`,
      [id],
    );
    await t.pg.query(
      `update calls set started_at=started_at-${shift},ended_at=ended_at-${shift},created_at=created_at-${shift} where lead_id=$1`,
      [id],
    );
    await t.pg.query(
      `update followups set created_at=created_at-${shift},due_at=due_at-${shift} where lead_id=$1`,
      [id],
    );
    await t.pg.query(
      `update crm_private.lead_protections set assigned_at=assigned_at-${shift},created_at=created_at-${shift} where lead_id=$1`,
      [id],
    );
    await t.pg.query(
      `update crm_private.followup_changes set old_due_at=old_due_at-${shift},new_due_at=new_due_at-${shift},created_at=created_at-${shift} where lead_id=$1`,
      [id],
    );
  } finally {
    await t.pg.exec("set session_replication_role=origin");
  }
}
const protection = async (id) =>
  (
    await t.one(
      "select public.protection_status(id) s from crm_private.lead_protections where lead_id=$1 order by created_at desc limit 1",
      [id],
    )
  )?.s;

beforeAll(async () => {
  t = await startCrmDatabase();
}, 60000);
afterAll(async () => {
  await t?.pg.close();
});
beforeEach(async () => {
  await resetPeople(t.pg, [admin, ali, sara]);
  // Every day a work day, so working days are calendar days below.
  await t.pg.exec(
    "update crm_settings set work_days='{1,2,3,4,5,6,7}';delete from attendance_holidays",
  );
  property = (
    await t.one(
      "insert into properties(title,location,price,type,area,area_unit) values('Fixture','Lahore',100,'House',5,'marla') returning id",
    )
  ).id;
});

describe("All my leads by temperature (update 094)", () => {
  it("filters an agent's own assigned leads by Hot, Warm or Cold, with search and outcome", async () => {
    const hot = await lead("Hina Hot", ali),
      warm = await lead("Waqar Warm", ali),
      cold = await lead("Kamran Cold", ali),
      none = await lead("Nadia None", ali),
      saras = await lead("Hamza Hot", sara);
    await call(hot, "Interested", { tags: ["Hot lead"] }).expect(201);
    await call(warm, "Follow-up required", {
      tags: ["Warm lead"],
      followUp: inDays(2),
    }).expect(201);
    await call(cold, "Not interested", { tags: ["Cold lead"] }).expect(201);
    await call(saras, "Interested", { by: sara, tags: ["Hot lead"] }).expect(
      201,
    );
    const names = async (q) =>
      (await api("get", "/my-leads?" + q).expect(200)).body.data.map(
        (r) => r.name,
      );
    expect(await names("view=assigned&temperature=hot")).toEqual(["Hina Hot"]);
    expect(await names("view=assigned&temperature=warm")).toEqual([
      "Waqar Warm",
    ]);
    expect(await names("temperature=cold")).toEqual(["Kamran Cold"]);
    expect(await names("temperature=none")).toEqual(["Nadia None"]);
    expect(await names("temperature=hot&search=hina")).toEqual(["Hina Hot"]);
    expect(await names("temperature=hot&search=waqar")).toEqual([]);
    expect(await names("temperature=hot&outcome=Interested")).toEqual([
      "Hina Hot",
    ]);
    expect((await names("view=assigned")).sort()).toEqual(
      ["Hina Hot", "Kamran Cold", "Nadia None", "Waqar Warm"].sort(),
    );
    expect(none).toBeTruthy();
    await api("get", "/my-leads?temperature=boiling").expect(400);
    await api("get", "/my-leads?temperature=hot", admin).expect(403);
    // Nothing stored changed: the temperature is still the call's tag.
    const { n } = await t.one(
      "select count(*)::int n from calls where 'Hot lead'=any(deal_tags)",
    );
    expect(n).toBe(2);
  });
});

describe("protected Lead pipeline (update 095)", () => {
  it("protects an Interested lead only with the customer's words or a next step, never a tag alone", async () => {
    const tagged = await lead("Tariq Tagged", ali);
    await call(tagged, "Interested", { tags: ["Hot lead"] }).expect(201);
    const refused = await protect(tagged).expect(422);
    expect(refused.body.error).toMatch(
      /short note about what the customer wants/,
    );
    expect(await protection(tagged)).toBeUndefined();
    // A note written in the prompt is saved and counts.
    const ok = await protect(tagged, ali, {
      note: "Wants a 5 marla corner plot near the park",
    }).expect(200);
    expect(ok.body.protection).toMatchObject({
      category: "interested",
      state: "active",
    });
    const notes = await t.one(
      "select count(*)::int n from notes where lead_id=$1",
      [tagged],
    );
    expect(notes.n).toBe(1);
    // A too-short note is kept but is not evidence.
    const short = await lead("Sana Short", ali);
    await call(short, "Interested").expect(201);
    const r = await protect(short, ali, { note: "ok" }).expect(422);
    expect(r.body.note_saved).toBe(true);
    // Call notes count too.
    const worded = await lead("Waleed Words", ali);
    await call(worded, "Interested", {
      notes: "Asked about payment plan for apartment",
    }).expect(201);
    await protect(worded).expect(200);
  });

  it("needs the follow-up, the visit or the deal behind each outcome", async () => {
    const fu = await lead("Faisal Followup", ali);
    await call(fu, "Follow-up required", {
      notes: "Call back after salary on Monday",
      followUp: inDays(3),
    }).expect(201);
    await protect(fu).expect(200);
    // Follow-up required whose follow-up is gone (cancelled) is refused.
    const nofu = await lead("Nabeel Nofollow", ali);
    await call(nofu, "Follow-up required", {
      notes: "Call back after salary on Monday",
      followUp: inDays(3),
    }).expect(201);
    await t.pg.query(
      "update followups set status='cancelled' where lead_id=$1",
      [nofu],
    );
    expect((await protect(nofu).expect(422)).body.error).toMatch(
      /Schedule the follow-up first/,
    );
    const sv = await lead("Saima Sitevisit", ali);
    await call(sv, "Site visit scheduled", {
      notes: "Coming Saturday with family",
    }).expect(201);
    expect((await protect(sv).expect(422)).body.error).toMatch(
      /Schedule the site visit first/,
    );
    await t.pg.query(
      "insert into visits(lead_id,property_id,agent_id,scheduled_at,status) values($1,$2,$3,now()+interval '2 days','scheduled')",
      [sv, property, ali],
    );
    await protect(sv).expect(200);
    const dd = await lead("Danish Deal", ali);
    await call(dd, "Deal discussion").expect(201);
    expect((await protect(dd).expect(422)).body.error).toMatch(/Add the deal/);
    await t.pg.query(
      "insert into deals(lead_id,property_id,agent_id,stage,expected_value) values($1,$2,$3,'negotiation',5000000)",
      [dd, property, ali],
    );
    const res = await protect(dd).expect(200);
    expect(res.body.protection.category).toBe("deal_discussion");
    // Not one of the four: refused with the outcome named.
    const no = await lead("Nadir Notinterested", ali);
    await call(no, "Not interested", { notes: "Bought elsewhere already" });
    expect((await protect(no).expect(422)).body.error).toMatch(
      /was marked Not interested/,
    );
    // No answered call at all.
    const silent = await lead("Salman Silent", ali);
    await call(silent, "No answer").expect(201);
    expect((await protect(silent).expect(422)).body.error).toMatch(
      /Log an answered call/,
    );
  });

  it("keeps a lead protectable after a newer unanswered call, and only its own agent can protect it", async () => {
    const id = await lead("Usman Unanswered", ali);
    await call(id, "Interested", {
      notes: "Wants a 10 marla house in phase 6",
    }).expect(201);
    await call(id, "No answer").expect(201);
    await protect(id).expect(200);
    const saras = await lead("Sobia Sara", sara);
    await call(saras, "Interested", {
      by: sara,
      notes: "Wants a 10 marla house in phase 6",
    }).expect(201);
    await protect(saras, ali).expect(404);
    await protect(saras, admin).expect(403);
    await api("post", `/leads/${saras}/unprotect`, ali).send({}).expect(404);
  });

  it("has no limit: 120 qualified leads of one agent are all protected", async () => {
    await t.pg.query(
      `do $$ declare i integer;l uuid;begin
        for i in 1..120 loop
         l=(public.create_lead(jsonb_build_object('name','Bulk '||i),'+92308'||lpad(i::text,7,'0'),'${admin}','fixture')).id;
         perform public.admin_assign_leads(array[l],'${admin}','${ali}','t');
         perform public.log_manual_call(l,'${ali}',jsonb_build_object('answered',true,
          'started_at',to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'duration_seconds',120,
          'outcome','Interested','notes','Wants a plot on installments near the main road'),'t');
         if not (public.lead_protect('${ali}',l,null,'t')->>'protected')::boolean then raise exception 'refused %',i;end if;
        end loop;end $$`,
    );
    const { n } = await t.one(
      "select count(*)::int n from crm_private.lead_protections where agent_id=$1 and ended_at is null",
      [ali],
    );
    expect(n).toBe(120);
    const overview = await api("get", "/protections/overview", admin).expect(
      200,
    );
    expect(overview.body.agents.find((a) => a.agent_id === ali)).toMatchObject({
      total: 120,
      interested: 120,
      patterns: [],
    });
    const focus = await api(
      "get",
      "/my-leads?view=pipeline&focus=pipeline&protection=protected",
    ).expect(200);
    expect(focus.body.count).toBe(120);
    expect(focus.body.categories).toMatchObject({
      protected: 120,
      interested: 120,
    });
  }, 120000);

  it("lists the focused pipeline by outcome, legacy leads unprotected, All called unchanged", async () => {
    const legacy = await lead("Laila Legacy", ali);
    await call(legacy, "Interested", { tags: ["Warm lead"] }).expect(201);
    const kept = await lead("Kashif Kept", ali);
    await call(kept, "Follow-up required", {
      notes: "Call back after salary on Monday",
      followUp: inDays(2),
    }).expect(201);
    await protect(kept).expect(200);
    const busy = await lead("Bushra Busy", ali);
    await call(busy, "Busy").expect(201);
    const focus = await api("get", "/my-leads?view=pipeline&focus=pipeline")
      .expect(200)
      .then((r) => r.body);
    expect(focus.data.map((r) => r.name).sort()).toEqual([
      "Kashif Kept",
      "Laila Legacy",
    ]);
    expect(focus.categories).toMatchObject({
      interested: 1,
      follow_up: 1,
      protected: 1,
      total: 2,
    });
    const row = (name) => focus.data.find((r) => r.name === name);
    expect(row("Laila Legacy").protection).toBe(null);
    expect(row("Kashif Kept").protection.state).toBe("active");
    const unprotected = await api(
      "get",
      "/my-leads?view=pipeline&focus=pipeline&protection=unprotected&category=interested",
    ).expect(200);
    expect(unprotected.body.data.map((r) => r.name)).toEqual(["Laila Legacy"]);
    // All called (update 093) still lists every called lead.
    const all = await api("get", "/my-leads?view=pipeline").expect(200);
    expect(all.body.data.map((r) => r.name).sort()).toEqual(
      ["Bushra Busy", "Kashif Kept", "Laila Legacy"].sort(),
    );
    await api("get", "/my-leads?view=assigned&focus=pipeline").expect(400);
    await api("get", "/my-leads?view=pipeline&category=interested").expect(400);
  });

  it("ends protection when the lead leaves the agent, is won or deleted; a newer No answer keeps it", async () => {
    const make = async (name) => {
      const id = await lead(name, ali);
      await call(id, "Interested", {
        notes: "Wants a 10 marla house in phase 6",
      }).expect(201);
      await protect(id).expect(200);
      return id;
    };
    const moved = await make("Majid Moved"),
      won = await make("Waseem Won"),
      gone = await make("Ghazala Gone"),
      quiet = await make("Qasim Quiet"),
      changed = await make("Rehan Changed");
    await assign([moved], sara);
    await t.pg.query("update leads set status='won' where id=$1", [won]);
    await t.pg.query("select delete_leads($1,$2,'Duplicate entry','t')", [
      [gone],
      admin,
    ]);
    await call(quiet, "No answer").expect(201);
    await call(changed, "Not interested", {
      notes: "Changed mind, bought elsewhere",
    }).expect(201);
    const ends = await t.all(
      "select l.name,p.end_reason from crm_private.lead_protections p join leads l on l.id=p.lead_id where p.ended_at is not null order by l.name",
    );
    expect(ends).toEqual([
      { name: "Ghazala Gone", end_reason: "lead_deleted" },
      { name: "Majid Moved", end_reason: "owner_changed" },
      { name: "Waseem Won", end_reason: "won" },
    ]);
    expect((await protection(quiet)).state).toBe("active");
    // A newer answered Not interested does not end it silently: an
    // administrator reviews it.
    const s = await protection(changed);
    expect(s.state).toBe("review");
    expect(s.outcome_changed).toBe("Not interested");
    // The new agent does not inherit it.
    const focus = await api(
      "get",
      "/my-leads?view=pipeline&focus=pipeline&protection=protected",
      sara,
    ).expect(200);
    expect(focus.body.count).toBe(0);
    const audit = await t.all(
      "select action,count(*)::int n from audit_log where action like 'lead.protection%' or action='lead.protected' group by 1 order by 1",
    );
    expect(audit).toEqual([
      { action: "lead.protected", n: 5 },
      { action: "lead.protection_ended", n: 3 },
    ]);
    // The agent takes a lead out themselves.
    await api("post", `/leads/${quiet}/unprotect`).send({}).expect(200);
    expect((await protection(quiet)).end_reason).toBe("withdrawn");
  });

  it("warns at 7 working days, asks for review at 14, and never counts holidays or approved leave", async () => {
    const id = await lead("Imran Inactive", ali);
    await call(id, "Interested", {
      notes: "Wants a 10 marla house in phase 6",
    }).expect(201);
    await protect(id).expect(200);
    await age(id, 8);
    let s = await protection(id);
    expect(s).toMatchObject({ state: "attention", inactive_days: 8 });
    expect(s.flags).toContain("inactive_7");
    await age(id, 7);
    s = await protection(id);
    expect(s).toMatchObject({ state: "review", inactive_days: 15 });
    // Two holidays and two days of approved leave are not working days.
    await t.pg.query(
      "insert into attendance_holidays(holiday_date,name,created_by) values((now() at time zone 'Asia/Karachi')::date-3,'Fixture holiday',$1),((now() at time zone 'Asia/Karachi')::date-4,'Fixture holiday 2',$1)",
      [admin],
    );
    await t.pg.query(
      "insert into attendance_leave_requests(user_id,leave_type,start_date,end_date,reason,status,reviewer_id,reviewed_at) values($1,'casual',(now() at time zone 'Asia/Karachi')::date-6,(now() at time zone 'Asia/Karachi')::date-5,'Family','approved',$2,now())",
      [ali, admin],
    );
    s = await protection(id);
    expect(s).toMatchObject({ state: "attention", inactive_days: 11 });
    // Still protected throughout.
    expect(s.ended_at).toBe(null);
  });

  it("lets administrators keep, extend without limit and release, with reasons and history", async () => {
    const id = await lead("Rizwan Review", ali);
    await call(id, "Interested", {
      notes: "Wants a 10 marla house in phase 6",
    }).expect(201);
    await protect(id).expect(200);
    await age(id, 20);
    const list = await api("get", "/protections?state=review", admin).expect(
      200,
    );
    expect(list.body.data.map((r) => r.name)).toEqual(["Rizwan Review"]);
    const pid = list.body.data[0].id;
    const review = (body, user = admin) =>
      api("post", `/protections/${pid}/review`, user).send(body);
    await review({ action: "keep", reason: "short" }).expect(400);
    await review({ action: "keep", reason: "Customer travelling" }, ali).expect(
      403,
    );
    const kept = await review({
      action: "keep",
      reason: "Customer is travelling until next month",
    }).expect(200);
    expect(kept.body).toMatchObject({ state: "attention", review_count: 1 });
    const day = (n) =>
      new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    for (let i = 1; i <= 5; i++)
      await review({
        action: "extend",
        reason: `Bank loan approval pending, round ${i}`,
        review_after: day(10 + i),
      }).expect(200);
    const s = await protection(id);
    expect(s).toMatchObject({ extension_count: 5, review_count: 6 });
    expect(s.flags).toContain("extended_often");
    expect(s.ended_at).toBe(null);
    await review({
      action: "extend",
      reason: "Too far ahead to be a real review date",
      review_after: day(400),
    }).expect(400);
    await review({
      action: "release",
      reason: "No progress after two months of reviews",
    }).expect(200);
    expect((await protection(id)).end_reason).toBe("released");
    const history = await api(
      "get",
      `/protections/${pid}/history`,
      admin,
    ).expect(200);
    expect(history.body.events.map((e) => e.action)).toEqual([
      "protected",
      "kept",
      "extended",
      "extended",
      "extended",
      "extended",
      "extended",
      "released",
    ]);
    expect(history.body.events[1]).toMatchObject({
      actor_name: "Owner",
      reason: "Customer is travelling until next month",
    });
    await review({ action: "keep", reason: "Already released lead" }).expect(
      404,
    );
    await api("get", "/protections/overview", ali).expect(403);
    await api("get", "/protections", ali).expect(403);
  });

  it("flags a follow-up more than 6 working days overdue for review and keeps it protected", async () => {
    const id = await lead("Omar Overdue", ali);
    await call(id, "Follow-up required", {
      notes: "Call back after salary on Monday",
      followUp: inDays(1),
    }).expect(201);
    await protect(id).expect(200);
    // Six days on, the follow-up is 5 working days overdue: attention.
    await age(id, 6);
    let s = await protection(id);
    expect(s.flags).toContain("followup_overdue");
    expect(s.flags).not.toContain("followup_missed");
    expect(s).toMatchObject({ state: "attention", followup_overdue_days: 5 });
    // Three more: 8 days overdue, more than 6, so administrators review it.
    await age(id, 3);
    s = await protection(id);
    expect(s.flags).toContain("followup_missed");
    expect(s).toMatchObject({ state: "review", ended_at: null });
  });
});

describe("Do Not Contact (update 095)", () => {
  it("hides the number, refuses reveal and calls, and ends protection", async () => {
    const id = await lead("Dilawar Donotcall", ali);
    await call(id, "Interested", {
      notes: "Wants a 10 marla house in phase 6",
    }).expect(201);
    await protect(id).expect(200);
    await api("post", `/leads/${id}/do-not-contact`)
      .send({ reason: "Asked us to stop calling" })
      .expect(201);
    await api("post", `/leads/${id}/do-not-contact`)
      .send({ reason: "Asked us to stop calling" })
      .expect(409);
    const row = (
      await api("get", "/my-leads?view=assigned").expect(200)
    ).body.data.find((r) => r.id === id);
    expect(row).toMatchObject({ phone: null, contact_blocked: true });
    const reveal = await api("get", `/leads/${id}/phone`);
    expect(reveal.status).toBe(409);
    expect(reveal.body.error).toMatch(/asked not to be contacted/);
    const logged = await call(id, "Interested", { notes: "Trying again" });
    expect(logged.status).toBe(409);
    expect(logged.body.error).toMatch(/asked not to be contacted/);
    expect((await protection(id)).end_reason).toBe("do_not_contact");
    // Admins see no number either.
    const detail = await api("get", `/leads/${id}`, admin).expect(200);
    expect(detail.body.phone).toBe(null);
    const safeguards = await api("get", `/leads/${id}/safeguards`).expect(200);
    expect(safeguards.body.contact_block).toMatchObject({
      reason: "Asked us to stop calling",
    });
    await api("get", `/leads/${id}/safeguards`, sara).expect(404);
  });

  it("covers the same exact number on another lead, never similar numbers", async () => {
    const first = await lead("Asad First", ali, "+923331234567");
    const similar = await lead("Sadia Similar", ali, "+923331234568");
    const tail = await lead("Tahir Tail", ali, "+923001234567");
    await api("post", `/leads/${first}/do-not-contact`, admin)
      .send({ reason: "Customer asked on WhatsApp to stop" })
      .expect(201);
    // The number is corrected on the first lead; a new inquiry with the old
    // number creates a new lead, still covered.
    await t.pg.query(
      "update crm_private.lead_phones set phone='+923339999999' where lead_id=$1",
      [first],
    );
    const again = await lead("Asad Again", null, "+923331234567");
    const blocked = async (id) =>
      (await t.one("select public.lead_contact_blocked($1) b", [id])).b;
    expect(await blocked(first)).toBe(true);
    expect(await blocked(again)).toBe(true);
    expect(await blocked(similar)).toBe(false);
    expect(await blocked(tail)).toBe(false);
    // Not given out: Auto Assign's pool skips it; assigning it is refused.
    const pool = await t.all("select id from public.auto_assign_pool(null)");
    expect(pool.map((r) => r.id)).not.toContain(again);
    const single = await api("post", `/leads/${again}/assign`, admin)
      .send({ agent_id: sara })
      .expect(409);
    expect(single.body.error).toMatch(/asked not to be contacted/);
    const bulk = await api("post", "/leads/assign-bulk", admin)
      .send({ lead_ids: [again], mode: "agent", agent_id: sara })
      .expect(200);
    expect(bulk.body).toMatchObject({ assigned: 0, failed: 1 });
    // Update 096: an agent-to-agent transfer is refused too, with the lead
    // named (clear the block first); the lead stays where it is.
    const moved = (await assign([first], sara)).rows[0].admin_assign_leads;
    expect(moved.results[0].reason).toMatch(/^HD-\d+: this customer asked not to be contacted/);
    expect(
      (await t.one("select assigned_agent from leads where id=$1", [first]))
        .assigned_agent,
    ).toBe(ali);
  });

  it("is cleared only by an administrator, with a reason", async () => {
    const id = await lead("Clara Clear", ali);
    await api("post", `/leads/${id}/do-not-contact`)
      .send({ reason: "Asked us to stop calling" })
      .expect(201);
    const page = await api("get", "/contact-blocks", admin).expect(200);
    expect(page.body.data).toHaveLength(1);
    const block = page.body.data[0];
    expect(block).toMatchObject({ lead_name: "Clara Clear", other_leads: 0 });
    await api("post", `/contact-blocks/${block.id}/clear`, ali)
      .send({ reason: "Customer called us back to buy" })
      .expect(403);
    await api("post", `/contact-blocks/${block.id}/clear`, admin)
      .send({ reason: "short" })
      .expect(400);
    await api("post", `/contact-blocks/${block.id}/clear`, admin)
      .send({ reason: "Customer called us back and asked for plots" })
      .expect(200);
    const row = (
      await api("get", "/my-leads?view=assigned").expect(200)
    ).body.data.find((r) => r.id === id);
    expect(row.phone).toMatch(/^\+92/);
    expect(row.contact_blocked).toBeFalsy();
    const cleared = await api(
      "get",
      "/contact-blocks?status=cleared",
      admin,
    ).expect(200);
    expect(cleared.body.data[0]).toMatchObject({
      cleared_by_name: "Owner",
      clear_reason: "Customer called us back and asked for plots",
    });
    const audit = await t.all(
      "select action from audit_log where action like 'lead.contact%' order by id",
    );
    expect(audit.map((a) => a.action)).toEqual([
      "lead.contact_blocked",
      "lead.contact_unblocked",
    ]);
  });
});

describe("follow-up history (update 095)", () => {
  it("records who changed a follow-up, when and why, and keeps the original time", async () => {
    const id = await lead("Hassan History", ali);
    const due = inDays(2);
    await call(id, "Follow-up required", {
      notes: "Call back after salary on Monday",
      followUp: due,
    }).expect(201);
    const { id: fid } = await t.one(
      "select id from followups where lead_id=$1",
      [id],
    );
    // Through the API (administrators; the agent route reads PostgREST's
    // computed workspace_state, which the test database adapter cannot) and
    // through the same database function the route calls, as the agent.
    const patch = (body) => api("patch", `/followups/${fid}`, admin).send(body);
    const asAgent = (data, reason) =>
      t.db.rpc(reason ? "followup_change" : "crm_mutate", {
        ...(reason
          ? {
              p_actor: ali,
              p_followup: fid,
              p_data: data,
              p_reason: reason,
              p_note: null,
              p_request: "t",
            }
          : {
              p_table: "followups",
              p_id: fid,
              p_data: data,
              p_actor: ali,
              p_request: "t",
            }),
      });
    // The customer asked for later, right after an answered call: it moves
    // the effective time.
    await patch({
      due_at: inDays(4),
      change_reason: "customer_requested",
      change_note: "Customer travelling",
    }).expect(200);
    // Internal postponements do not.
    expect((await asAgent({ due_at: inDays(6) }, "internal")).error).toBe(
      undefined,
    );
    expect((await asAgent({ due_at: inDays(7) })).error).toBe(undefined);
    await patch({ due_at: inDays(8), change_reason: "made_up" }).expect(400);
    const h = (await api("get", `/followups/${fid}/history`).expect(200)).body;
    expect(h.events.map((e) => [e.event, e.reason, e.actor_name])).toEqual([
      ["created", "not_given", "Ali Agent"],
      ["rescheduled", "customer_requested", "Owner"],
      ["rescheduled", "internal", "Ali Agent"],
      ["rescheduled", "not_given", "Ali Agent"],
    ]);
    expect(h.events[1].customer_contact_at).toBeTruthy();
    expect(h.events[1].note).toBe("Customer travelling");
    expect(Date.parse(h.events[0].new_due_at)).toBe(Date.parse(due));
    expect(Date.parse(h.effective_due_at)).toBe(
      Date.parse(h.events[1].new_due_at),
    );
    expect(h.postponements).toBe(2);
    // Completed, reopened; a change with no CRM user is the system's.
    await patch({ status: "completed" }).expect(200);
    await patch({ status: "pending" }).expect(200);
    await t.pg.query(
      "update followups set due_at=due_at+interval '1 day' where id=$1",
      [fid],
    );
    const later = (await api("get", `/followups/${fid}/history`).expect(200))
      .body;
    expect(later.events.slice(4).map((e) => [e.event, e.actor_name])).toEqual([
      ["completed", "Owner"],
      ["reopened", "Owner"],
      ["rescheduled", "System"],
    ]);
    // Another agent sees nothing; an administrator sees it.
    await api("get", `/followups/${fid}/history`, sara).expect(404);
    await api("get", `/followups/${fid}/history`, admin).expect(200);
  });

  it("does not count a customer request without an answered call in the last day", async () => {
    const id = await lead("Umair Unverified", ali);
    await call(id, "Follow-up required", {
      notes: "Call back after salary on Monday",
      followUp: inDays(2),
    }).expect(201);
    await age(id, 3);
    const { id: fid, due_at } = await t.one(
      "select id,due_at from followups where lead_id=$1",
      [id],
    );
    await api("patch", `/followups/${fid}`, admin)
      .send({ due_at: inDays(5), change_reason: "customer_requested" })
      .expect(200);
    const h = (await api("get", `/followups/${fid}/history`).expect(200)).body;
    expect(h.events.at(-1)).toMatchObject({
      reason: "customer_requested",
      customer_contact_at: null,
    });
    expect(Date.parse(h.effective_due_at)).toBe(new Date(due_at).getTime());
    expect(h.postponements).toBe(1);
  });

  it("keeps the history of a follow-up cancelled by reassignment", async () => {
    const id = await lead("Rabia Reassigned", ali);
    await call(id, "Follow-up required", {
      notes: "Call back after salary on Monday",
      followUp: inDays(2),
    }).expect(201);
    await assign([id], sara);
    const events = await t.all(
      "select event,new_status from crm_private.followup_changes where lead_id=$1 order by id",
      [id],
    );
    expect(events).toEqual([
      { event: "created", new_status: "pending" },
      { event: "cancelled", new_status: "cancelled" },
    ]);
  });
});

describe("database permissions (update 095)", () => {
  it("gives browsers nothing and the server only the API functions", async () => {
    const rows = await t.all(
      `select p.proname,has_function_privilege('authenticated',p.oid,'execute') browser,
        has_function_privilege('anon',p.oid,'execute') anon,has_function_privilege('service_role',p.oid,'execute') server
       from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname = any($1)`,
      [
        [
          "lead_protect",
          "lead_unprotect",
          "protection_review",
          "protection_overview",
          "protection_list",
          "contact_block_record",
          "contact_block_clear",
          "followup_change",
          "lead_safeguards",
          "lead_contact_blocked",
          "protection_status",
          "working_days_between",
          "lead_protection_evidence",
        ],
      ],
    );
    expect(rows.every((r) => !r.browser && !r.anon)).toBe(true);
    const server = Object.fromEntries(rows.map((r) => [r.proname, r.server]));
    expect(server).toMatchObject({
      lead_protect: true,
      protection_review: true,
      contact_block_record: true,
      lead_contact_blocked: false,
      protection_status: false,
      working_days_between: false,
      lead_protection_evidence: false,
    });
    const tables = await t.all(
      "select c.relname,has_table_privilege('authenticated',c.oid,'select') s from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='crm_private' and c.relname in ('lead_protections','lead_protection_events','contact_blocks','followup_changes')",
    );
    expect(tables).toHaveLength(4);
    expect(tables.every((r) => !r.s)).toBe(true);
  });
});
