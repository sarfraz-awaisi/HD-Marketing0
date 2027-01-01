import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 105: salary & payroll from attendance. Synthetic people and money
// only. October 2026 (a past month whenever this runs): Thursday the 1st,
// Mondays to Saturdays 10:00-18:00 with 15 minutes' grace, Sundays off
// (4, 11, 18, 25): 31 days, 27 scheduled.
const admin = "10500000-0000-4000-8000-000000000001",
  agent = "10500000-0000-4000-8000-000000000002",
  other = "10500000-0000-4000-8000-000000000003",
  staff = "10500000-0000-4000-8000-000000000004";
const OCT = "2026-10-01";
let pg, db, one, all;
beforeAll(async () => {
  ({ pg, db, one, all } = await startCrmDatabase());
}, 240000);
afterAll(async () => {
  await pg?.close();
});
beforeEach(async () => {
  await resetPeople(pg, [admin, agent, other]);
  await pg.query(
    "insert into auth.users(id,email,email_confirmed_at) values($1,'staff@gmail.com',now())",
    [staff],
  );
  await pg.query(
    "update profiles set active=true,role='staff',name='Hina Staff' where id=$1",
    [staff],
  );
  // Payroll history is append-only (a trigger refuses deletes); between
  // tests it is emptied with truncate, which no row trigger sees.
  await pg.exec(
    "truncate crm_private.payroll_audit;delete from attendance_policies;insert into attendance_policies(name,shift_start,shift_end,work_days,grace_minutes,effective_from) values('HD Marketing standard','10:00','18:00','{1,2,3,4,5,6}',15,'2026-10-01');update attendance_periods set starts_on='2026-10-01';",
  );
});
const app = () => createApp(trustedMfaFixture(db));
const api = (method, path, user = admin) =>
  request(app())
    [method]("/api" + path)
    .set({ Authorization: "Bearer " + user });
const pk = (day, time) => `${day}T${time}:00+05:00`;
const checkIn = (user, day, time) =>
  pg.query("select public.attendance_check_in_at($1,$2,'t')", [
    user,
    pk(day, time),
  ]);
const checkOut = (user, day, time) =>
  pg.query("select public.attendance_check_out_at($1,$2,'t')", [
    user,
    pk(day, time),
  ]);
const work = async (user, day, inAt, outAt = "18:00") => {
  await checkIn(user, day, inAt);
  if (outAt) await checkOut(user, day, outAt);
};
const leave = (user, type, from, to) =>
  pg.query(
    "insert into attendance_leave_requests(user_id,leave_type,start_date,end_date,reason,status,reviewer_id,reviewed_at) values($1,$2,$3,$4,'Family','approved',$5,now())",
    [user, type, from, to, admin],
  );
// Rule versions for a past month go straight into the table: the API
// refuses them (no deductions after the fact), which is tested below.
const rules = (rules, from = OCT, scope = "all", employee = null) =>
  pg.query(
    "insert into crm_private.payroll_policies(scope,employee_id,effective_from,rules,created_by) values($1,$2,$3,crm_private.payroll_rules_check($4),$5)",
    [scope, employee, from, JSON.stringify(rules), admin],
  );
const salary = (user, amount, from = OCT) =>
  api("post", `/admin/attendance/payroll/employees/${user}/salary`)
    .send({ effective_from: from, base_salary: amount })
    .expect(201);
const calc = async (user, month = OCT) =>
  (await one("select crm_private.payroll_calc($1,$2) c", [user, month])).c;
const charged = (c, rule) =>
  c.items.filter((i) => i.rule === rule && i.status === "charged");
const pdf = (req) =>
  req.buffer(true).parse((res, cb) => {
    const parts = [];
    res.on("data", (b) => parts.push(Buffer.from(b)));
    res.on("end", () => cb(null, Buffer.concat(parts)));
  });

describe("Salary & payroll (105): the calculation", () => {
  it("late arrivals: 3 free a month, then the fine each; within grace, holidays and repeat check-ins never count", async () => {
    await rules({ divisor: "fixed_30" });
    await salary(agent, "60000");
    for (const d of ["05", "06", "07", "08", "09"])
      await work(agent, `2026-10-${d}`, "10:30");
    await work(agent, "2026-10-12", "10:10"); // within the 15 minutes' grace
    await work(agent, "2026-10-13", "10:40");
    // Declared a holiday afterwards: that late arrival no longer counts.
    await pg.query(
      "insert into attendance_holidays(holiday_date,name,created_by) values('2026-10-13','Company day',$1)",
      [admin],
    );
    await expect(checkIn(agent, "2026-10-05", "11:00")).rejects.toThrow(
      /already checked in/,
    );
    const c = await calc(agent);
    expect(c.attendance).toMatchObject({
      late: 5,
      late_free: 3,
      late_charged: 2,
    });
    expect(charged(c, "late").map((i) => [i.day, i.amount])).toEqual([
      ["2026-10-08", 500],
      ["2026-10-09", 500],
    ]);
    expect(c.deductions.late).toBe(1000);
    expect(c.totals).toEqual({
      gross: 60000,
      deductions: 1000,
      net: 59000,
    });
    // Late rule off: recorded, never charged.
    await pg.exec("delete from crm_private.payroll_policies");
    await rules({ divisor: "fixed_30", late: { enabled: false } });
    expect((await calc(agent)).deductions.late).toBe(0);
  });

  it("approved off: the monthly allowance is free, each extra day costs a day's pay; unpaid leave a day's pay; no divisor blocks instead of guessing", async () => {
    await salary(agent, "60000");
    await leave(agent, "casual", "2026-10-14", "2026-10-15");
    await leave(agent, "unpaid", "2026-10-16", "2026-10-16");
    await rules({});
    let c = await calc(agent);
    expect(c.attendance).toMatchObject({
      leave: 2,
      leave_extra: 1,
      unpaid_leave: 1,
    });
    expect(c.items.filter((i) => i.status === "needs_divisor")).toHaveLength(2);
    expect(c.blocking).toBe(1);
    expect(c.issues.map((i) => i.code)).toContain("divisor_needed_deductions");
    await pg.exec("delete from crm_private.payroll_policies");
    await rules({ divisor: "fixed_30" });
    c = await calc(agent);
    expect(c.deductions.leave).toBe(4000); // 2 x 60000/30
    expect(c.totals.net).toBe(56000);
    expect(c.blocking).toBe(0);
  });

  it("missed checkouts are counted and flagged after 3, never fined unless a fine is set; absences need a review only when the absence rule is on", async () => {
    await salary(agent, "60000");
    await rules({ divisor: "calendar_days" });
    for (const d of ["19", "20", "21", "22"])
      await work(agent, `2026-10-${d}`, "10:00", null);
    let c = await calc(agent);
    expect(c.attendance.missed_checkout).toBe(4);
    expect(c.deductions.missed_checkout).toBe(0);
    expect(c.issues).toContainEqual(
      expect.objectContaining({
        code: "missed_checkout_serious",
        blocking: false,
      }),
    );
    // Every other work day is an absence: reviewed or not, no deduction
    // while the absence rule is off.
    expect(c.attendance.absent).toBe(23);
    expect(c.deductions.absence).toBe(0);
    expect(c.blocking).toBe(0);
    await pg.exec("delete from crm_private.payroll_policies");
    await rules({
      divisor: "calendar_days",
      absence: { enabled: true, multiplier: 1 },
    });
    c = await calc(agent);
    expect(c.issues).toContainEqual(
      expect.objectContaining({ code: "absence_review", blocking: true }),
    );
    await api("post", `/admin/attendance/payroll/employees/${agent}/absences`)
      .send({ day: "2026-10-01", decision: "unauthorized", reason: "No call" })
      .expect(200);
    await api("post", `/admin/attendance/payroll/employees/${agent}/absences`)
      .send({ day: "2026-10-02", decision: "excused", reason: "Was unwell" })
      .expect(200);
    // A day that was worked is not an absence.
    await api("post", `/admin/attendance/payroll/employees/${agent}/absences`)
      .send({ day: "2026-10-19", decision: "unauthorized", reason: "Wrong" })
      .expect(409);
    c = await calc(agent);
    expect(c.attendance).toMatchObject({
      absent_unauthorized: 1,
      absent_excused: 1,
      absent_pending: 21,
    });
    expect(c.deductions.absence).toBe(1935.48); // 60000/31
  });

  it("part months: joining mid-month and a salary change use the chosen divisor, in numeric", async () => {
    await pg.query(
      "update attendance_periods set starts_on='2026-10-15' where user_id=$1",
      [agent],
    );
    await salary(agent, "60000", "2026-10-15");
    await rules({});
    expect((await calc(agent)).issues).toContainEqual(
      expect.objectContaining({ code: "divisor_needed", blocking: true }),
    );
    await pg.exec("delete from crm_private.payroll_policies");
    await rules({ divisor: "fixed_30" });
    // 17 days to the month's end = days 15 to 30 of a 30-day month.
    expect((await calc(agent)).totals.gross).toBe(32000);
    await pg.exec("delete from crm_private.payroll_policies");
    await rules({ divisor: "calendar_days" });
    expect((await calc(agent)).totals.gross).toBe(32903.23);
    // Whole month, raise from the 16th: 15/31 x 60,000 + 16/31 x 90,000.
    await salary(other, "60000");
    await salary(other, "90000", "2026-10-16");
    expect((await calc(other)).totals.gross).toBe(75483.87);
    // Small amounts add up exactly.
    for (const amount of ["0.10", "0.20"])
      await api(
        "post",
        `/admin/attendance/payroll/employees/${other}/adjustments`,
      )
        .send({ month: "2026-10", kind: "recovery", amount, reason: "Test" })
        .expect(201);
    const c = await calc(other);
    expect(c.totals.deductions).toBe(0.3);
    expect(c.totals.net).toBe(75483.57);
  });

  it("waivers cancel one charged day with a reason; each item is in the payroll history", async () => {
    await rules({ divisor: "fixed_30" });
    await salary(agent, "60000");
    for (const d of ["05", "06", "07", "08"])
      await work(agent, `2026-10-${d}`, "10:30");
    expect((await calc(agent)).deductions.late).toBe(500);
    await api(
      "post",
      `/admin/attendance/payroll/employees/${agent}/adjustments`,
    )
      .send({
        month: "2026-10",
        kind: "waiver",
        waiver_rule: "late",
        waiver_day: "2026-10-08",
        reason: "Road closed",
      })
      .expect(201);
    const c = await calc(agent);
    expect(c.deductions.late).toBe(0);
    expect(c.attendance.late_waived).toBe(1);
    const history = await all(
      "select action,reason from crm_private.payroll_audit where employee_id=$1 order by id",
      [agent],
    );
    expect(history.map((h) => h.action)).toEqual([
      "payroll.salary_set",
      "payroll.adjustment_added",
    ]);
    // The general audit log has the action, never an amount.
    const general = await all(
      "select metadata from audit_log where entity='payroll'",
    );
    expect(JSON.stringify(general)).not.toMatch(/60000|amount|salary/);
  });
});

describe("Salary & payroll (105): rules, lifecycle, slips and access", () => {
  it("rule versions: structured settings only, never for a past month, a started month only when confirmed", async () => {
    const send = (body) =>
      api("post", "/admin/attendance/payroll/rules").send({
        scope: "all",
        rules: { divisor: "fixed_30" },
        ...body,
      });
    await send({ effective_from: "2026-10-01" }).expect(400);
    await send({
      effective_from: "2099-01-01",
      rules: { late: { fine: "1+1" } },
    }).expect(400);
    await send({
      effective_from: "2099-01-01",
      rules: { formula: "salary*2" },
    }).expect(400);
    const { body } = await send({ effective_from: "2099-01-01" }).expect(201);
    expect(body.rules).toMatchObject({
      late: { enabled: true, free_per_month: 3, fine: 500 },
      leave: { enabled: true, free_per_month: 1 },
      absence: { enabled: false },
      missed_checkout: { enabled: false, fine: null },
      divisor: "fixed_30",
    });
    await send({ effective_from: "2099-01-01" }).expect(409);
    const now = (
      await one(
        "select to_char(date_trunc('month',public.attendance_local_date(now())),'YYYY-MM-DD') m",
      )
    ).m;
    await send({ effective_from: now }).expect(409);
    await send({ effective_from: now, confirm_started_month: true }).expect(
      201,
    );
    expect(
      (await api("get", "/admin/attendance/payroll/rules").expect(200)).body
        .versions,
    ).toHaveLength(2);
  });

  it("Draft → Attendance review → Ready → Finalized (slips, notices without amounts) → Locked; finalized pay changes only by amendment", async () => {
    await rules({ divisor: "fixed_30" });
    await salary(agent, "60000");
    await salary(other, "45000");
    await pg.query(
      "insert into crm_private.payroll_absence_reviews(employee_id,day,decision,reason,decided_by) values($1,'2026-10-01','excused','Fixture',$2)",
      [agent, admin],
    );
    const runs = "/admin/attendance/payroll/runs";
    const run = (await api("post", runs).send({ month: "2026-10" }).expect(201))
      .body;
    expect(run).toMatchObject({ employees: 2, status: "draft", version: 1 });
    await api("post", runs).send({ month: "2026-10" }).expect(409);
    const move = (to, version, extra = {}) =>
      api("post", `${runs}/${run.id}/move`).send({ to, version, ...extra });
    await move("ready", 1).expect(409); // draft → ready skips the review
    await move("review", 1).expect(200);
    await move("review", 1).expect(409); // stale version
    // A pending correction blocks approval until it is decided.
    await pg.query(
      "insert into attendance_corrections(user_id,attendance_date,correction_type,requested_check_in_at,reason) values($1,'2026-10-02','missing_check_in',$2,'Forgot')",
      [other, pk("2026-10-02", "10:00")],
    );
    await move("ready", 2).expect(409);
    await pg.query(
      "update attendance_corrections set status='rejected',reviewer_id=$1,reviewed_at=now() where user_id=$2",
      [admin, other],
    );
    await move("ready", 2).expect(200);
    const finalized = (await move("finalized", 3).expect(200)).body;
    expect(finalized).toMatchObject({ status: "finalized", slips: 2 });
    await api("post", `${runs}/${run.id}/recalculate`)
      .send({ version: 4 })
      .expect(409);
    await expect(
      pg.query(
        "update crm_private.payroll_lines set net=1 where employee_id=$1",
        [agent],
      ),
    ).rejects.toThrow(/amendment/);
    await expect(
      pg.query("update crm_private.salary_slips set net=1"),
    ).rejects.toThrow(/amendment/);
    await expect(
      pg.query("delete from crm_private.payroll_audit"),
    ).rejects.toThrow(/cannot be changed/);
    const notices = await all(
      "select title,body,link from notifications where type='payroll_slip' order by user_id",
    );
    expect(notices).toHaveLength(2);
    expect(JSON.stringify(notices)).not.toMatch(/Rs ?\d|60,?000|45,?000/);
    // A salary change or new rules cannot reach a finalized month.
    await api("post", `/admin/attendance/payroll/employees/${agent}/salary`)
      .send({ effective_from: "2026-10-20", base_salary: "70000" })
      .expect(409);
    // Amendment: a bonus added after finalizing → slip version 2.
    await api(
      "post",
      `/admin/attendance/payroll/employees/${agent}/adjustments`,
    )
      .send({
        month: "2026-10",
        kind: "bonus",
        amount: "2500",
        reason: "Target met",
      })
      .expect(201);
    const amended = (
      await api("post", `${runs}/${run.id}/amend`)
        .send({ employee_id: agent, reason: "Bonus approved late" })
        .expect(201)
    ).body;
    expect(amended.reference).toMatch(/-V2$/);
    const slips = await all(
      "select version,status,net::text from crm_private.salary_slips where employee_id=$1 order by version",
      [agent],
    );
    expect(slips).toEqual([
      { version: 1, status: "superseded", net: "60000.00" },
      { version: 2, status: "issued", net: "62500.00" },
    ]);
    await api("post", `${runs}/${run.id}/amend`)
      .send({ employee_id: agent, reason: "Nothing new" })
      .expect(409);
    await move("locked", 4).expect(400); // a reason is required
    await move("locked", 4, { reason: "October closed" }).expect(200);
    await api(
      "post",
      `/admin/attendance/payroll/employees/${other}/adjustments`,
    )
      .send({
        month: "2026-10",
        kind: "recovery",
        amount: "500",
        reason: "Advance",
      })
      .expect(201);
    await api("post", `${runs}/${run.id}/amend`)
      .send({ employee_id: other, reason: "Recovery" })
      .expect(400); // locked: an approval reference is required
    await api("post", `${runs}/${run.id}/amend`)
      .send({ employee_id: other, reason: "Recovery", reference: "APR-7" })
      .expect(201);
    const overview = (
      await api(
        "get",
        "/admin/attendance/payroll/overview?month=2026-10",
      ).expect(200)
    ).body;
    expect(overview.run).toMatchObject({ status: "locked" });
    expect(overview.totals).toMatchObject({
      employees: 2,
      net: 62500 + 44500,
    });
  });

  it("access: administrators only for payroll; each employee their own figures and slips; slips are private downloads", async () => {
    await rules({ divisor: "fixed_30" });
    await salary(agent, "60000");
    await salary(other, "50000");
    await salary(staff, "40000");
    const run = (
      await api("post", "/admin/attendance/payroll/runs")
        .send({ month: "2026-10" })
        .expect(201)
    ).body;
    for (const [to, version] of [
      ["review", 1],
      ["ready", 2],
      ["finalized", 3],
    ])
      await api("post", `/admin/attendance/payroll/runs/${run.id}/move`)
        .send({ to, version })
        .expect(200);
    for (const who of [agent, staff]) {
      await api(
        "get",
        "/admin/attendance/payroll/overview?month=2026-10",
        who,
      ).expect(403);
      await api("get", "/admin/attendance/payroll/staff", who).expect(403);
      await api(
        "post",
        `/admin/attendance/payroll/employees/${who}/salary`,
        who,
      )
        .send({ effective_from: "2099-01-01", base_salary: "999999" })
        .expect(403);
    }
    await request(app())
      .get("/api/attendance/salary?month=2026-10")
      .expect(401);
    const mine = (
      await api("get", "/attendance/salary/slips", agent).expect(200)
    ).body;
    expect(mine).toHaveLength(1);
    // The reference carries the whole employee ID (never cut to 4 digits).
    const { uid } = await one("select uid::text from profiles where id=$1", [
      agent,
    ]);
    expect(mine[0].reference).toBe(`HDM-202610-${uid.padStart(4, "0")}-V1`);
    const theirs = (
      await api("get", "/attendance/salary/slips", other).expect(200)
    ).body[0];
    // Someone else's slip does not exist for you.
    await api("get", `/attendance/salary/slips/${theirs.id}`, agent).expect(
      404,
    );
    await api("get", `/attendance/salary/slips/${theirs.id}/pdf`, agent).expect(
      404,
    );
    const res = await pdf(
      api("get", `/attendance/salary/slips/${mine[0].id}/pdf`, agent),
    ).expect(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["cache-control"]).toMatch(/no-store/);
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="salary-slip-${mine[0].reference}.pdf"`,
    );
    expect(res.body.subarray(0, 8).toString()).toBe("%PDF-1.4");
    expect(res.body.toString("latin1")).toContain("Rs 60,000.00");
    // Staff reach their own salary page and slip; the administrator any slip.
    const staffSlip = (
      await api("get", "/attendance/salary/slips", staff).expect(200)
    ).body[0];
    await pdf(
      api("get", `/attendance/salary/slips/${staffSlip.id}/pdf`, staff),
    ).expect(200);
    await pdf(
      api("get", `/admin/attendance/payroll/slips/${theirs.id}/pdf`),
    ).expect(200);
    // The whole month in one PDF: administrators only; a summary page, then
    // each employee's full slip.
    const all = await pdf(
      api("get", "/admin/attendance/payroll/slips/pdf?month=2026-10"),
    ).expect(200);
    expect(all.headers["content-type"]).toBe("application/pdf");
    expect(all.headers["cache-control"]).toMatch(/no-store/);
    expect(all.headers["content-disposition"]).toBe(
      'attachment; filename="salary-slips-2026-10.pdf"',
    );
    const whole = all.body.toString("latin1");
    // A summary page, then at least a page for each of the three employees.
    expect(Number(/\/Count (\d+)/.exec(whole)[1])).toBeGreaterThanOrEqual(4);
    for (const s of [...mine, theirs, staffSlip])
      expect(whole).toContain(`(${s.reference})`);
    expect(whole).toContain("(Rs 60,000.00)");
    for (const who of [agent, staff])
      await api(
        "get",
        "/admin/attendance/payroll/slips/pdf?month=2026-10",
        who,
      ).expect(403);
    const none = await api(
      "get",
      "/admin/attendance/payroll/slips/pdf?month=2026-09",
    ).expect(404);
    expect(none.body.error).toMatch(/No salary slips/);
    await api(
      "get",
      "/admin/attendance/payroll/slips/pdf?month=October",
    ).expect(400);
  });

  it("employees see their attendance allowances; salary-based estimates only when the rules allow it", async () => {
    await rules({ divisor: "fixed_30" });
    await salary(agent, "60000");
    for (const d of ["05", "06", "07", "08"])
      await work(agent, `2026-10-${d}`, "10:30");
    await leave(agent, "casual", "2026-10-14", "2026-10-15");
    let me = (
      await api("get", "/attendance/salary?month=2026-10", agent).expect(200)
    ).body;
    expect(me).toMatchObject({
      estimate_shown: false,
      estimate: null,
      late_fine_total: 500,
      attendance: { late: 4, late_free: 3, leave: 2, leave_allowed: 1 },
    });
    const extraLeave = me.items.find(
      (i) => i.rule === "leave" && i.status === "charged",
    );
    expect(extraLeave.amount).toBeNull(); // a day's pay is not shown
    expect(JSON.stringify(me)).not.toMatch(/60000|base_salary/);
    await pg.exec(
      "update crm_private.payroll_policies set rules=jsonb_set(rules,'{show_estimate_to_employee}','true')",
    );
    me = (
      await api("get", "/attendance/salary?month=2026-10", agent).expect(200)
    ).body;
    expect(me.estimate.totals).toEqual({
      gross: 60000,
      deductions: 2500,
      net: 57500,
    });
  });

  it("warnings: late arrivals in the current month against the allowance, once each, never blocking a check-in", async () => {
    await rules({}, "2026-10-01");
    // An earlier month's attendance (an administrator's entry) warns no one.
    for (const d of ["05", "06", "07", "08"])
      await work(agent, `2026-10-${d}`, "10:30");
    // This month's first five working days (Mondays to Saturdays).
    const days = (
      await all(
        "select to_char(g,'YYYY-MM-DD') d from generate_series(date_trunc('month',public.attendance_local_date(now())),date_trunc('month',public.attendance_local_date(now()))+interval '1 month -1 day',interval '1 day') g where extract(isodow from g)<7 order by g limit 5",
      )
    ).map((r) => r.d);
    for (const d of days.slice(0, 4)) await work(agent, d, "10:30");
    const notes = await all(
      "select title,body from notifications where user_id=$1 and type='payroll_attendance' order by created_at,title",
      [agent],
    );
    expect(notes.map((n) => n.title)).toEqual([
      "Late arrivals this month: 1 of 3 free used",
      "Late arrivals this month: 2 of 3 free used",
      "All 3 free late arrivals used this month",
      "Late arrival 4 this month",
    ]);
    expect(notes[3].body).toMatch(/Rs 500 is deducted|deduction of Rs 500/);
    // A broken rule set never stops attendance.
    await pg.exec(
      "update crm_private.payroll_policies set rules=jsonb_set(rules,'{late,free_per_month}','\"x\"')",
    );
    await work(agent, days[4], "10:30");
    expect(
      (
        await one(
          "select count(*)::int n from attendance_records where user_id=$1",
          [agent],
        )
      ).n,
    ).toBe(9);
  });
});
